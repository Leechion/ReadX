"""Whether the desktop shell's own UI is open, on Linux X11: asked just before every ``watch_and_click`` click.

The screen stream reads the target window's own pixels and the windows above it. GNOME Shell (and other
compositing shells) draw their own UI inside the compositor, not as windows: the Activities overview, top-bar
menus, the Alt-Tab switcher, the run dialog, the lock screen. A click sent then goes into that UI, not into the
target. Two checks tell it, and a check that cannot answer refuses the click:

* **The pointer grab** (every X11 desktop): the shell holds an active pointer grab while its modal UI is open
  (on GNOME, ``Main.pushModal``). The bridge asks for the pointer on the root window and lets it go at once
  (``x11.Display.pointer_taken``): when another client holds it, the click does not go. A drag another program
  holds, or your own held button, is refused too, on the safe side. For about 0.1 ms the bridge holds the pointer:
  a press in that instant is not delivered.
* **The overview** (GNOME, or a session that does not say which desktop it is): GNOME Shell's own
  ``OverviewActive`` property, read over the session D-Bus with ``gdbus`` (allowed without GNOME's unsafe mode; a
  ``gdbus`` process per click). True, no answer within ``DBUS_WAIT``, or any other error: no click. No GNOME Shell
  on the bus (``ServiceUnknown``) means no overview only on GNOME Flashback, which names itself
  (``GNOME-Flashback:GNOME``) and runs no GNOME Shell; the pointer check still runs there. Anywhere else it refuses:
  the bus asked may not be the desktop's (one GLib autolaunched, a stale address, ``dbus-run-session``, ``ssh -X``).
  A desktop that names itself and not GNOME (KDE, Xfce...) is not asked.
  This runs inside the cover read, so it counts in that read's age (``COVER_SEND_MAX``): a slow answer makes the
  read too old, and the click does not go.

Not seen by either: UI the shell shows without a grab (notification banners, volume and brightness pop-ups, an
extension's own pop-ups), and anything that opens between the check and the click.

Nothing here needs a permission or leaves the computer: the local X server and the session bus are asked.
"""

import os
import re
import subprocess
from typing import Callable, Mapping

DBUS_WAIT = 0.3  # s at most for GNOME Shell's answer; its time counts in the cover read's age (COVER_SEND_MAX)
PREFIX = "the desktop's own"  # how every "covered" reason from here begins

TAKEN = (f"{PREFIX} menu, overview, switcher or lock screen may be open: another program holds the pointer (it "
         "can also be an app's own menu, a drag or a held button)")
OVERVIEW = f"{PREFIX} Activities overview is open"

NO_SHELL = ("org.freedesktop.DBus.Error.ServiceUnknown", "org.freedesktop.DBus.Error.NameHasNoOwner")
_ERROR = re.compile(r"^Error: GDBus\.Error:([A-Za-z0-9_.]+): ")  # gdbus's own line; the error's name, nothing quoted
_GET = ["gdbus", "call", "--session", "--dest", "org.gnome.Shell", "--object-path", "/org/gnome/Shell", "--method",
        "org.freedesktop.DBus.Properties.Get", "org.gnome.Shell", "OverviewActive"]


def _desktops(env: Mapping[str, str] | None) -> list[str]:
    env = os.environ if env is None else env
    return [part.strip().casefold() for part in env.get("XDG_CURRENT_DESKTOP", "").split(":") if part.strip()]


def flashback(env: Mapping[str, str] | None = None) -> bool:
    """Whether the session names itself GNOME Flashback (``GNOME-Flashback:GNOME``): GNOME without GNOME Shell."""
    return "gnome-flashback" in _desktops(env)


def gnome(env: Mapping[str, str] | None = None) -> bool | None:
    """Whether this session's desktop is GNOME (``XDG_CURRENT_DESKTOP``, e.g. ``ubuntu:GNOME``); None when the
    session does not say (unset or empty): then GNOME Shell is asked as on GNOME."""
    parts = _desktops(env)
    return ("gnome" in parts) if parts else None


class ShellCheck:
    """The two checks for one stream. ``overview()`` before the helper's cover read, ``pointer()`` after it (the
    quicker one last, nearest the click). Each: ``None`` nothing open, ``(True, why)`` the shell's UI is open,
    ``(False, why)`` it cannot be told."""

    def __init__(self, display, *, on_gnome: bool | None, flashback: bool = False, run: Callable = subprocess.run):
        self._display = display  # an x11.Display, or None: then the pointer cannot be asked
        self._gnome = on_gnome
        self._flashback = flashback  # only then does no GNOME Shell on the bus mean no overview
        self._run = run

    def overview(self) -> tuple[bool, str] | None:
        if self._gnome is False:  # another desktop, by its own word
            return None
        try:
            done = self._run(_GET, capture_output=True, text=True, timeout=DBUS_WAIT)
        except (OSError, subprocess.SubprocessError) as error:
            return False, f"GNOME Shell could not be asked whether its overview is open ({type(error).__name__})"
        said = (done.stdout or "").strip()
        if done.returncode != 0 and self._flashback:
            named = _ERROR.match((done.stderr or "").strip())
            if named and named.group(1) in NO_SHELL:
                return None  # GNOME Flashback runs no GNOME Shell: no overview (the pointer check still runs)
        if done.returncode != 0 or said not in ("(<true>,)", "(<false>,)"):
            return False, "GNOME Shell did not say whether its overview is open"
        return (True, OVERVIEW) if said == "(<true>,)" else None

    def pointer(self) -> tuple[bool, str] | None:
        if self._display is None:
            return False, "the X display could not be opened to ask whether the shell holds the pointer"
        try:
            taken = self._display.pointer_taken()
        except OSError as error:
            return False, f"whether the shell holds the pointer could not be read ({type(error).__name__})"
        if taken is None:
            return False, "whether the shell holds the pointer could not be read"
        return (True, TAKEN) if taken else None

    def close(self) -> None:
        if self._display is not None:
            self._display.close()
            self._display = None


def open_check(env: Mapping[str, str] | None = None) -> ShellCheck:
    """The checks on their own X connection (closed by ``close``); with no display, one whose pointer check says it
    cannot be told."""
    from . import x11

    return ShellCheck(x11.open_display(), on_gnome=gnome(env), flashback=flashback(env))
